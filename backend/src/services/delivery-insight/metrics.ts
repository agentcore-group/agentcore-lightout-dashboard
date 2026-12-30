// REQ-2026-1661：交付概览 + Token 概览——指标口径纯函数（零 DB/零网络/零副作用，node:test 直接覆盖）。
// 设计契约 §2.4/§3/§5 冻结口径的单一事实源；两聚合服务共用，杜绝口径漂移。
// 纪律：缺数一律 null（前端显「—」），不造数、未采集不当零；比率 0..1；时长分钟；百分位 ceil(n×r) 1-based。

import type {
  BlockedItem, CompletedReqRow, EventRow, ExecRow, LeaseRow, QueueRow,
  RequirementFacts, RoundRow, WindowTeamRow, ProjectTeamRow,
} from './rows';
import type { TeamRef } from './contract';

export const DAY_MS = 86400000;

/** UTC 日键（YYYY-MM-DD）。REQ-2026-1661 返修 D1：pg 驱动 timestamptz 返回 Date 对象，
 *  行内时间戳一律经本 helper 取日键（new Date(string|Date) 双形状安全），禁止对原始行字段直接 .slice。
 *  store 加载层另做 Date→ISO 字符串归一（normalizeRowDates），两层防御保证真实数据形状不 500。 */
export function utcDayKey(v: string | Date): string {
  return new Date(v).toISOString().slice(0, 10);
}

/** UTC 日界（ms） */
export function utcDayStart(t: number): number {
  const d = new Date(t);
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate());
}

/** 窗口 UTC 日枚举（升序、缺日由消费点补 0；空窗口 since==until → []）。
 *  未满日（§2.4-7）：当前 UTC 日、窗口首尾截断日 → partial=true（空心点、不计日均）。 */
export function enumerateDays(since: Date, until: Date, now: Date): { day: string; partial: boolean; start: number; end: number }[] {
  if (since >= until) return [];
  const first = utcDayStart(since.getTime());
  const last = utcDayStart(until.getTime() - 1);
  const today = utcDayStart(now.getTime());
  const out: { day: string; partial: boolean; start: number; end: number }[] = [];
  for (let t = first; t <= last; t += DAY_MS) {
    out.push({
      day: new Date(t).toISOString().slice(0, 10),
      partial: t < since.getTime() || t + DAY_MS > until.getTime() || t === today,
      start: t,
      end: t + DAY_MS,
    });
  }
  return out;
}

/** day 参数校验（§2.1：须落在归一窗口 UTC 日枚举内，否则 400；非法日历日期同样拒绝） */
export function dayInWindow(day: string, since: Date, until: Date): boolean {
  if (since >= until) return false;
  const t = Date.parse(day + 'T00:00:00.000Z');
  // Date.parse 会将 2 月 30 日顺延至 3 月，须比对原日键。
  if (!Number.isFinite(t) || utcDayKey(new Date(t)) !== day) return false;
  return t >= utcDayStart(since.getTime()) && t <= utcDayStart(until.getTime() - 1);
}

/** 缺省归一（§2.1 逐字沿用既有 token-overview 顺序：先归一再校验；默认近 8 天与原型默认档一致） */
export function normalizeInsightWindow(q: { since?: string; until?: string }, now: Date): { since: Date; until: Date } {
  const until = q.until ? new Date(q.until) : now;
  const since = q.since ? new Date(q.since) : new Date(until.getTime() - 8 * DAY_MS);
  return { since, until };
}

/** 环比上期 = 紧邻等长前窗 [since−span, since)（§2.4-8） */
export function prevWindow(since: Date, until: Date): { prevSince: Date; prevUntil: Date } {
  const span = until.getTime() - since.getTime();
  return { prevSince: new Date(since.getTime() - span), prevUntil: new Date(since.getTime()) };
}

/** 百分位（§2.4-13：排序后 ceil(n×r) 位，1-based，原型 qtile 同式）；空样本 → null */
export function percentile(values: number[], r: number): number | null {
  if (!values.length) return null;
  const sorted = values.slice().sort((a, b) => a - b);
  const idx = Math.ceil(sorted.length * r) - 1;
  return sorted[Math.min(Math.max(idx, 0), sorted.length - 1)];
}

/** 中位数（偶数样本取中间两值均值）；空样本 → null */
export function median(values: number[]): number | null {
  if (!values.length) return null;
  const sorted = values.slice().sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

export interface Interval { start: number; end: number }

/** 区间并集（重叠只计一次，§2.4-10）；非法区间（end<start）丢弃 */
export function unionIntervals(intervals: Interval[]): Interval[] {
  const valid = intervals.filter(i => Number.isFinite(i.start) && Number.isFinite(i.end) && i.end >= i.start);
  valid.sort((a, b) => a.start - b.start || a.end - b.end);
  const out: Interval[] = [];
  for (const iv of valid) {
    const last = out[out.length - 1];
    if (last && iv.start <= last.end) last.end = Math.max(last.end, iv.end);
    else out.push({ ...iv });
  }
  return out;
}

/** 区间裁剪到 [lo, hi]（等待区间裁剪到 [sent_at, completed_at]） */
export function clipIntervals(intervals: Interval[], lo: number, hi: number): Interval[] {
  const out: Interval[] = [];
  for (const iv of intervals) {
    const start = Math.max(iv.start, lo);
    const end = Math.min(iv.end, hi);
    if (end > start) out.push({ start, end });
  }
  return out;
}

export function sumIntervals(intervals: Interval[]): number {
  return intervals.reduce((s, iv) => s + (iv.end - iv.start), 0);
}

/** 用量求和（与 sumUsageTokens/TOKEN_USAGE_CTE 逐字同口径）：
 *  total=Σ(totalTokens ?? input+output)；cached⊆input 不另计总量；
 *  非数组/空数组/全非数值 → null（未采集，绝不记 0）。 */
export function usageTotals(usage: unknown): { total: number; input: number; output: number; cached: number } | null {
  if (!Array.isArray(usage) || !usage.length) return null;
  let total = 0, input = 0, output = 0, cached = 0, any = false;
  for (const u of usage) {
    if (!u || typeof u !== 'object') continue;
    const item = u as Record<string, unknown>;
    const num = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) ? v : 0);
    const it = num(item.inputTokens);
    const ot = num(item.outputTokens);
    const tt = typeof item.totalTokens === 'number' && Number.isFinite(item.totalTokens) ? item.totalTokens : it + ot;
    if (typeof item.totalTokens === 'number' || typeof item.inputTokens === 'number' || typeof item.outputTokens === 'number') any = true;
    total += tt;
    input += it;
    output += ot;
    cached += num(item.cachedInputTokens);
  }
  return any ? { total, input, output, cached } : null;
}

/** 执行级团队键（§2.4-9）：solo 通道固定 'solo'；team 通道取 team_name 原值（null → null，不造数） */
export function execTeamKey(exec: Pick<ExecRow, 'channel' | 'team_name'>): string | null {
  return exec.channel === 'solo' ? 'solo' : (exec.team_name || null);
}

/** winning 团队归属（§2.4-9）：最后一条 outcome=success 执行（attempt/id 降序首条）的 team_name；
 *  solo 执行 → 'solo'；无 success 行回落 requirement_queue.team_name；
 *  REQ-2026-1661 返修 D2（QA 首测，契约 §2.4-9 2026-12-21 修订）：success 行 team_name 为空
 *  （legacy 回填边缘）同样回落 queue.team_name，与「无 success 行回落」语义一致化；
 *  两者皆无 → null（计入全局、不计团队行，不伪造归属；meta.unattributedCompleted 披露）。 */
export function winningTeamOf(execs: ExecRow[], queueTeamName: string | null | undefined): string | null {
  const success = execs.filter(e => e.outcome === 'success');
  success.sort((a, b) => Number(b.attempt) - Number(a.attempt) || Number(b.id) - Number(a.id));
  const last = success[0];
  if (last) {
    const key = execTeamKey(last);
    if (key) return key;
    if (queueTeamName) return queueTeamName;
    if (execs.some(e => e.channel === 'solo')) return 'solo';
    return null;
  }
  if (queueTeamName) return queueTeamName;
  // 无 success 执行但存在 solo 执行痕迹 → 单兵口径（真实通道证据，非造数）
  if (execs.some(e => e.channel === 'solo')) return 'solo';
  return null;
}

/** 轮次来源（input_snapshot.origin 派生；legacy 轮无键恒 dispatch，与 requirement-round-service 同口径） */
export function roundOrigin(round: RoundRow): 'dispatch' | 'continue-modify' {
  return round.input_snapshot?.origin === 'continue-modify' ? 'continue-modify' : 'dispatch';
}

/** 轮次↔执行归属（复用 loadRoundInvestments 语义：round_dispatched 事件映射优先 ?? 轮次行 task_id 直接匹配 ?? null） */
export function buildRoundAttribution(rounds: RoundRow[], events: EventRow[]): Map<string, number> {
  const roundNos = new Set(rounds.map(r => Number(r.round_no)));
  const eventRound = new Map<string, number>();
  for (const ev of events) {
    if (ev.event_type !== 'round_dispatched') continue;
    const tid = typeof ev.payload?.taskId === 'string' ? ev.payload.taskId : '';
    const no = Number(ev.payload?.roundNo);
    if (tid && Number.isInteger(no) && roundNos.has(no)) eventRound.set(tid, no);
  }
  const roundByTaskId = new Map<string, number>();
  for (const r of rounds) if (r.task_id) roundByTaskId.set(r.task_id, Number(r.round_no));
  const out = new Map<string, number>();
  for (const [tid, no] of roundByTaskId) out.set(tid, no);
  for (const [tid, no] of eventRound) out.set(tid, no); // 事件映射优先（早期 attempt 仅事件留痕）
  return out;
}

export type AttemptKind = 'first' | 'continue' | 'rework' | 'retry';
export interface ExecClassification {
  roundNo: number | null;
  kind: AttemptKind;
  label: string;
  /** 同轮重试序号（1-based；非重试为 0） */
  retryIndex: number;
}

/** 轮次/尝试归类（§2.4-5）：同轮内按 sent_at/id 升序首条=该轮首次执行
 *  （roundNo=1→first；roundNo>1 且 origin=dispatch→continue；origin=continue-modify→rework），
 *  其余=retry（「重试 N」）；roundNo=null（legacy）首条=first、其余=retry，label 标「历史执行」。 */
export function classifyExecs(execs: ExecRow[], rounds: RoundRow[], events: EventRow[]): Map<string, ExecClassification> {
  const attribution = buildRoundAttribution(rounds, events);
  const originByRound = new Map<number, 'dispatch' | 'continue-modify'>();
  for (const r of rounds) originByRound.set(Number(r.round_no), roundOrigin(r));
  const groups = new Map<string, ExecRow[]>();
  for (const e of execs) {
    const no = attribution.get(e.task_id);
    const key = no == null ? 'legacy' : String(no);
    const list = groups.get(key) ?? [];
    list.push(e);
    groups.set(key, list);
  }
  const out = new Map<string, ExecClassification>();
  for (const [key, list] of groups) {
    list.sort((a, b) => {
      const sa = a.sent_at ? Date.parse(a.sent_at) : Number.MAX_SAFE_INTEGER;
      const sb = b.sent_at ? Date.parse(b.sent_at) : Number.MAX_SAFE_INTEGER;
      return sa - sb || Number(a.id) - Number(b.id);
    });
    const no = key === 'legacy' ? null : Number(key);
    let retryIndex = 0;
    list.forEach((e, i) => {
      if (i === 0) {
        const kind: AttemptKind = no == null ? 'first' : no === 1 ? 'first'
          : originByRound.get(no) === 'continue-modify' ? 'rework' : 'continue';
        out.set(e.id, {
          roundNo: no, kind, retryIndex: 0,
          label: no == null ? '历史执行 · 首次执行' : `第 ${no} 轮 · 首次执行`,
        });
      } else {
        retryIndex++;
        out.set(e.id, {
          roundNo: no, kind: 'retry', retryIndex,
          label: no == null ? `历史执行 · 重试 ${retryIndex}` : `第 ${no} 轮 · 重试 ${retryIndex}`,
        });
      }
    });
  }
  return out;
}

/** 事件区间配对（startType→endType，时序首个未消费配对；taskId 双方皆有时精确匹配；未配对截止 now） */
export function pairEventIntervals(events: EventRow[], startType: string, endType: string, now: Date): Interval[] {
  const sorted = events.slice().sort((a, b) => Date.parse(a.created_at) - Date.parse(b.created_at));
  const ends = sorted.filter(e => e.event_type === endType);
  const consumed = new Set<number>();
  const out: Interval[] = [];
  for (const ev of sorted) {
    if (ev.event_type !== startType) continue;
    const start = Date.parse(ev.created_at);
    const startTask = typeof ev.payload?.taskId === 'string' ? ev.payload.taskId : null;
    let end = now.getTime();
    for (let i = 0; i < ends.length; i++) {
      if (consumed.has(i)) continue;
      const cand = ends[i];
      const ct = Date.parse(cand.created_at);
      if (ct < start) continue;
      const candTask = typeof cand.payload?.taskId === 'string' ? cand.payload.taskId : null;
      if (startTask && candTask && startTask !== candTask) continue;
      consumed.add(i);
      end = ct;
      break;
    }
    out.push({ start, end });
  }
  return out;
}

/** 等待区间并集（§2.4-10 四类来源，重叠只计一次，裁剪到 [sent_at, completed_at]）；缺 sent_at → null */
export function waitIntervalsOf(
  req: CompletedReqRow, queue: QueueRow | undefined, leases: LeaseRow[], events: EventRow[], now: Date,
): number | null {
  if (!req.sent_at) return null;
  const lo = Date.parse(req.sent_at);
  const hi = Date.parse(req.completed_at);
  const intervals: Interval[] = [];
  // ① 队列 [enqueued_at, sent_at]（队列行一需求一行；缺 sent_at 不造区间）
  if (queue?.sent_at) intervals.push({ start: Date.parse(queue.enqueued_at), end: Date.parse(queue.sent_at) });
  // ② 租约等待 [registered_at, 终态时刻或 now（活跃）]（按批次去重：行即唯一批次）
  for (const lw of leases) {
    const end = lw.recovered_at ?? lw.manual_at ?? lw.superseded_at;
    intervals.push({ start: Date.parse(lw.registered_at), end: end ? Date.parse(end) : now.getTime() });
  }
  // ③ 阻塞 [blocked 事件, 配对 resumed 事件]（未配对截止 now）
  intervals.push(...pairEventIntervals(events, 'agent_team_task_blocked', 'agent_team_task_resumed', now));
  // ④ 待确认 [round_completed 事件, 配对 requirement_confirmed 事件]（未配对截止 now）
  intervals.push(...pairEventIntervals(events, 'round_completed', 'requirement_confirmed', now));
  return sumIntervals(clipIntervals(unionIntervals(intervals), lo, hi));
}

/** 待确认区间总 ms（仅配对成功的 round_completed→requirement_confirmed；无配对 → null，排除披露不当 0） */
export function confirmMsOf(events: EventRow[], now: Date): number | null {
  const confirmedAt = new Set(
    events.filter(e => e.event_type === 'requirement_confirmed').map(e => Date.parse(e.created_at)),
  );
  if (!confirmedAt.size) return null;
  const pairs = pairEventIntervals(events, 'round_completed', 'requirement_confirmed', now);
  const paired = pairs.filter(p => confirmedAt.has(p.end));
  if (!paired.length) return null;
  return sumIntervals(paired);
}

/** 阶段活动区间并集 ms（§2.4-11：轮次 started_at/finished_at 为活动区间，排除等待；未结束轮截止 now） */
export function stageMsOf(rounds: RoundRow[], scopes: string[], now: Date): number | null {
  const intervals: Interval[] = [];
  for (const r of rounds) {
    if (!scopes.includes(r.scope) || !r.started_at) continue;
    intervals.push({ start: Date.parse(r.started_at), end: r.finished_at ? Date.parse(r.finished_at) : now.getTime() });
  }
  if (!intervals.length) return null;
  return sumIntervals(unionIntervals(intervals));
}

/** 单需求派生事实（两服务共用；全部口径见 §2.4/§3） */
export function computeRequirementFacts(
  req: CompletedReqRow, execs: ExecRow[], rounds: RoundRow[], events: EventRow[],
  queue: QueueRow | undefined, leases: LeaseRow[], now: Date,
): RequirementFacts {
  const requirementId = Number(req.id);
  const classification = classifyExecs(execs, rounds, events);
  const usages = execs.map(e => usageTotals(e.usage));
  const completeUsage = execs.length > 0 && usages.every(u => u != null);
  let inputTokens = 0, outputTokens = 0, cachedTokens = 0, redoTokens = 0;
  const originByRound = new Map<number, 'dispatch' | 'continue-modify'>();
  for (const r of rounds) originByRound.set(Number(r.round_no), roundOrigin(r));
  execs.forEach((e, i) => {
    const u = usages[i];
    if (!u) return;
    inputTokens += u.input;
    outputTokens += u.output;
    cachedTokens += u.cached;
    const cls = classification.get(e.id);
    if (cls?.roundNo != null && originByRound.get(cls.roundNo) === 'continue-modify') redoTokens += u.total;
  });
  const usageTotalSum = usages.reduce((s, u) => s + (u?.total ?? 0), 0);
  const totalTokens = completeUsage ? usageTotalSum : null;
  // 首轮首次执行：round1 归类 first；legacy 无轮次行取全部执行首条（attempt/id 升序）
  let onceSuccess = false;
  if (rounds.length) {
    onceSuccess = execs.some(e => {
      const cls = classification.get(e.id);
      return cls?.roundNo === 1 && cls.kind === 'first' && e.outcome === 'success';
    });
  } else {
    const sorted = execs.slice().sort((a, b) => Number(a.attempt) - Number(b.attempt) || Number(a.id) - Number(b.id));
    onceSuccess = sorted[0]?.outcome === 'success';
  }
  const manualIntervention = events.some(e =>
    e.event_type === 'agent_team_task_assist_submitted' || e.event_type === 'agent_team_tl_message_sent')
    || leases.some(lw => lw.recovery_kind === 'manual' || lw.manual_at != null);
  const reworkRounds = rounds.filter(r => roundOrigin(r) === 'continue-modify').length;
  const hasRetry = execs.some(e => classification.get(e.id)?.kind === 'retry');
  const durationMin = req.sent_at
    ? (Date.parse(req.completed_at) - Date.parse(req.sent_at)) / 60000
    : null;
  const terminal = leases.filter(lw => lw.status === 'recovered' || lw.status === 'manual');
  const recoveryLatencies = leases
    .filter(lw => lw.status === 'recovered' && lw.recovered_at)
    .map(lw => Date.parse(lw.recovered_at!) - Date.parse(lw.registered_at))
    .filter(ms => ms >= 0);
  const envMs = leases.length
    ? leases.reduce((s, lw) => {
      const end = lw.recovered_at ?? lw.manual_at ?? lw.superseded_at;
      return s + Math.max(0, (end ? Date.parse(end) : now.getTime()) - Date.parse(lw.registered_at));
    }, 0)
    : null;
  return {
    requirementId,
    winningTeam: winningTeamOf(execs, queue?.team_name),
    durationMin,
    waitMs: waitIntervalsOf(req, queue, leases, events, now),
    confirmMs: confirmMsOf(events, now),
    manualIntervention,
    reworkRounds,
    hasRetry,
    onceSuccess,
    completeUsage,
    totalTokens,
    usageTotalSum,
    inputTokens,
    outputTokens,
    cachedTokens,
    redoTokens,
    stageMs: {
      clarify: stageMsOf(rounds, ['analysis', 'design'], now),
      dev: stageMsOf(rounds, ['implement'], now),
      qa: stageMsOf(rounds, ['verify'], now),
    },
    queueMs: queue?.sent_at ? Date.parse(queue.sent_at) - Date.parse(queue.enqueued_at) : null,
    envMs,
    leaseEpisodes: leases.filter(lw => lw.status !== 'superseded').length,
    leaseTerminal: terminal.length,
    leaseAutoRecovered: terminal.filter(lw => lw.status === 'recovered' && lw.recovery_kind === 'auto').length,
    recoveryLatencies,
    hasRoundSnapshot: rounds.length > 0,
  };
}

/** teams 合并排序（§2.2：project_agent_team.id 升序在前，其余 team_name 升序，'solo' 恒末位；
 *  全集 = 窗口执行团队 ∪ 完成需求执行团队（保证 winning 团队必有行，团队行相加=全部）∪ 导入团队；
 *  team 过滤时仅含该团队） */
export function mergeTeams(
  imported: ProjectTeamRow[], windowRows: WindowTeamRow[], extraTeamNames: string[],
  soloPresent: boolean, teamFilter?: string,
): TeamRef[] {
  if (teamFilter) {
    return [{ teamKey: teamFilter, teamName: teamFilter === 'solo' ? '单兵' : teamFilter }];
  }
  // 导入、窗口、完成归属可能有相同的键；单兵只在末尾输出一次，未归属只作统计桶。
  const seen = new Set<string>();
  const ordered: string[] = [];
  const extras: string[] = [];
  const consider = (key: string | null, target: string[]) => {
    if (!key || seen.has(key)) return;
    seen.add(key);
    if (key !== 'solo' && key !== 'unattributed') target.push(key);
  };
  const sortedImported = imported.slice().sort((a, b) => Number(a.id) - Number(b.id));
  for (const t of sortedImported) consider(t.team_name, ordered);
  for (const r of windowRows) consider(execTeamKey(r), extras);
  for (const n of extraTeamNames) consider(n, extras);
  extras.sort((a, b) => a.localeCompare(b, 'zh-CN'));
  const out = ordered.concat(extras).map(teamKey => ({ teamKey, teamName: teamKey }));
  if (soloPresent || seen.has('solo')) out.push({ teamKey: 'solo', teamName: '单兵' });
  return out;
}

/** scopeLabel（§2.3：如「全部团队 · 12/13 – 12/20」，UTC 截取） */
export function scopeLabelOf(teamLabel: string, since: Date, until: Date): string {
  if (since >= until) return `${teamLabel} · 空时间范围`;
  const md = (t: number): string => {
    const d = new Date(t);
    return `${d.getUTCMonth() + 1}/${d.getUTCDate()}`;
  };
  return `${teamLabel} · ${md(since.getTime())} – ${md(until.getTime() - 1)}`;
}

/* ---------------- 健康评价与异常建议（§5 阈值冻结） ---------------- */

export type TargetStatus = 'met' | 'miss' | 'risk' | 'lowSample' | 'noData';
export type HealthLevel = 'healthy' | 'watch' | 'risk' | 'lowSample';

export const HEALTH_THRESHOLDS = {
  minSample: 10,
  firstPassTarget: 0.8, firstPassRisk: 0.6,
  unattendedTarget: 0.8,
  p90TargetMin: 180, p90RiskMin: 240,
  waitShareTarget: 0.2, waitShareRisk: 0.35,
  blockedRiskMinutes: 120,
  coverageTarget: 0.95,
} as const;

/** 概览指标达标状态（§5：不可得 noData；样本不足非阻塞指标 lowSample；blocked 按持续时长升 risk） */
export function overviewTargetStatus(
  key: string, value: number | null, sample: number, blockedRisk: boolean,
): TargetStatus | null {
  if (key === 'completed') return null;
  if (value == null) return 'noData';
  if (key !== 'blocked' && sample < HEALTH_THRESHOLDS.minSample) return 'lowSample';
  const T = HEALTH_THRESHOLDS;
  switch (key) {
    case 'firstPass': return value >= T.firstPassTarget ? 'met' : value < T.firstPassRisk ? 'risk' : 'miss';
    case 'unattended': return value >= T.unattendedTarget ? 'met' : 'miss';
    case 'p90': return value > T.p90RiskMin ? 'risk' : value > T.p90TargetMin ? 'miss' : 'met';
    case 'waitShare': return value > T.waitShareRisk ? 'risk' : value > T.waitShareTarget ? 'miss' : 'met';
    case 'blocked': return blockedRisk ? 'risk' : value >= 1 ? 'miss' : 'met';
    default: return null;
  }
}

const SEVERITY: Record<string, number> = { met: 0, noData: -1, lowSample: -1, miss: 1, risk: 2 };

/** 健康合成（§5：level=max 各规则 severity；lowSample 且无 severity → lowSample；noData 不参与） */
export function healthLevelOf(ruleStatuses: TargetStatus[], sample: number): HealthLevel {
  let max = 0;
  for (const s of ruleStatuses) max = Math.max(max, SEVERITY[s] ?? -1);
  if (max >= 2) return 'risk';
  if (max === 1) return 'watch';
  return sample < HEALTH_THRESHOLDS.minSample ? 'lowSample' : 'healthy';
}

/** 阻塞持续分钟（观测快照口径） */
export function blockedMinutes(item: BlockedItem, now: Date): number {
  return Math.max(0, Math.floor((now.getTime() - item.sinceMs) / 60000));
}

/** 异常建议（§5 生成规则，severity 降序；无异常 → [] 前端隐藏） */
export function buildAttention(
  blocked: BlockedItem[], now: Date,
  overview: { unattended: number | null; waitShare: number | null; p90: number | null },
  sample: number, coverageMissing: number,
): { severity: 'risk' | 'watch'; text: string; detail: string }[] {
  const out: { severity: 'risk' | 'watch'; text: string; detail: string }[] = [];
  const T = HEALTH_THRESHOLDS;
  // ① 每条活跃阻塞「团队 · 原因 · N 分钟」+ 类别指引
  for (const b of blocked) {
    const minutes = blockedMinutes(b, now);
    const reason = b.reason || '等待人工介入';
    const guidance = b.kind === 'lease'
      ? (b.purpose === 'verify' ? '请核对验收负责人及待验项' : '请核对验证租约与队列顺位')
      : '请查看阻塞详情';
    out.push({
      severity: minutes >= T.blockedRiskMinutes ? 'risk' : 'watch',
      text: `${b.teamName} · ${reason} · ${minutes} 分钟`,
      detail: guidance,
    });
  }
  // ② 首轮达标距目标差（仅可得时；本期恒不可得 → 不生成，不伪造）
  // ③ 无人干预低于参考目标
  if (sample >= T.minSample && overview.unattended != null && overview.unattended < T.unattendedTarget) {
    out.push({
      severity: 'watch',
      text: `无人干预交付率 ${(overview.unattended * 100).toFixed(1)}%，低于参考目标 80%`,
      detail: '口径：完成需求中无人工救场事件且无继续修改返工轮的占比；请核对人工救场与返工记录',
    });
  }
  // ④ 等待占比超标 / 交付耗时偏长 → 按阶段排查
  if (sample >= T.minSample && overview.waitShare != null && overview.waitShare > T.waitShareTarget) {
    out.push({
      severity: overview.waitShare > T.waitShareRisk ? 'risk' : 'watch',
      text: `等待占比 ${(overview.waitShare * 100).toFixed(1)}%，超过目标 20%`,
      detail: '请按阶段排查：排队 / 环境租约等待 / 阻塞 / 待确认区间',
    });
  }
  if (sample >= T.minSample && overview.p90 != null && overview.p90 > T.p90TargetMin) {
    out.push({
      severity: overview.p90 > T.p90RiskMin ? 'risk' : 'watch',
      text: `交付耗时 P90 ${Math.round(overview.p90)} 分钟，超过目标 3h`,
      detail: '请按阶段排查交付时长（澄清 / 开发 / 测试 / 待验收）',
    });
  }
  // ⑤ 用量不完整 → 成本对比仅供参考
  if (coverageMissing > 0) {
    out.push({
      severity: 'watch',
      text: `用量不完整 ${coverageMissing} 项`,
      detail: '团队用量经 SLS 延迟补采（终态后约 60 分钟），成本对比仅供参考',
    });
  }
  // severity 降序（稳定排序保持生成次序）
  return out.sort((a, b) => (a.severity === b.severity ? 0 : a.severity === 'risk' ? -1 : 1));
}
